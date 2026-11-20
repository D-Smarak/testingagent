import type pg from 'pg';

/**
 * Weekly signal digest over jobs, incidents, assertions and model_usage: the five signals that should steer
 * tuning work (noisy detectors, flaky probes, slow engines, free-model health, coverage gaps). Read-only.
 */
export async function buildDigest(db: pg.Pool, opts: {days?: number; project?: string} = {}) {
  const days = Math.min(Math.max(1, opts.days ?? 7), 90);
  const project = opts.project ? (await db.query('SELECT id FROM projects WHERE name=$1', [opts.project])).rows[0]?.id : null;
  if (opts.project && !project) throw Object.assign(Error('Unknown project ' + opts.project), {statusCode: 404});
  const scope = (alias: string) => (project ? `AND ${alias}.project_id='${project}'` : '');
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, [days, ...params])).rows;

  const dismissed = await q(`SELECT i.defect_class AS "defectClass", COALESCE(i.resolution->>'dismissedBy','admin') AS source, count(*)::int AS count,
      sum(i.occurrence_count)::int AS occurrences, (array_agg(i.resolution->>'reason' ORDER BY i.updated_at DESC))[1] AS "latestReason"
    FROM incidents i WHERE i.status='dismissed' AND i.updated_at > now() - make_interval(days => $1) ${scope('i')}
    GROUP BY 1,2 ORDER BY count DESC LIMIT 10`);

  const flaky = await q(`WITH s AS (
      SELECT a.probe_key, a.details->'probe' AS probe, a.status, a.recorded_at,
             lag(a.status) OVER (PARTITION BY a.probe_key ORDER BY a.recorded_at) AS prev
      FROM job_assertions a JOIN jobs j ON j.id=a.job_id
      WHERE a.status IN ('passed','failed') AND a.recorded_at > now() - make_interval(days => $1) ${scope('j')})
    SELECT probe->>'surface' AS surface, probe->>'location' AS location, probe->>'deviceProfile' AS "deviceProfile", probe->>'defectClass' AS "defectClass",
      count(*) FILTER (WHERE prev IS NOT NULL AND prev<>status)::int AS flips, count(*)::int AS runs,
      count(*) FILTER (WHERE status='failed')::int AS failures
    FROM s GROUP BY probe_key, probe HAVING count(*) FILTER (WHERE prev IS NOT NULL AND prev<>status) >= 2
    ORDER BY flips DESC, runs DESC LIMIT 10`);

  const engines = await q(`WITH d AS (
      SELECT j.engine, j.status, EXTRACT(EPOCH FROM (j.updated_at - e.created_at)) AS seconds
      FROM jobs j JOIN LATERAL (SELECT created_at FROM job_events WHERE job_id=j.id AND kind='started' ORDER BY created_at DESC LIMIT 1) e ON true
      WHERE j.status NOT IN ('queued','running') AND j.created_at > now() - make_interval(days => $1) ${scope('j')})
    SELECT engine, count(*)::int AS runs, round(percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds)::numeric, 1)::float AS "medianSeconds",
      round(percentile_cont(0.95) WITHIN GROUP (ORDER BY seconds)::numeric, 1)::float AS "p95Seconds",
      count(*) FILTER (WHERE status IN ('blocked','interrupted'))::int AS "blockedOrInterrupted"
    FROM d GROUP BY engine ORDER BY "p95Seconds" DESC NULLS LAST LIMIT 12`);

  const models = await q(`SELECT model, count(*)::int AS attempts,
      count(*) FILTER (WHERE outcome='ok' OR (outcome IS NULL AND status='settled'))::int AS ok,
      count(*) FILTER (WHERE outcome='failover:429')::int AS "rateLimited",
      count(*) FILTER (WHERE outcome='quota:account')::int AS "accountQuota",
      count(*) FILTER (WHERE outcome LIKE 'failover:%' AND outcome<>'failover:429')::int AS "otherTransient",
      count(*) FILTER (WHERE outcome='no-structured-verdict')::int AS "verdictMisses",
      count(*) FILTER (WHERE status='uncertain')::int AS errors,
      count(*) FILTER (WHERE tier='probe')::int AS probes,
      COALESCE(sum(actual_usd),0)::float AS "usd"
    FROM model_usage WHERE created_at > now() - make_interval(days => $1) GROUP BY model ORDER BY attempts DESC LIMIT 20`);

  const stale = await q(`SELECT surface, count(*)::int AS locations, count(*) FILTER (WHERE last_visited_at < now() - make_interval(days => $1))::int AS "notVisitedInWindow"
    FROM screen_coverage c WHERE true ${scope('c')} GROUP BY surface ORDER BY surface`);
  const projects = (await db.query(`SELECT id, name, config FROM projects WHERE schema_version=2 ${project ? 'AND id=$1' : ''}`, project ? [project] : [])).rows;
  const gaps: {project: string; target: string; neverVisited: string[]}[] = [];
  for (const p of projects)
    for (const t of (p.config?.targets ?? []).filter((t: any) => t.kind === 'web' && t.routeSeeds?.length)) {
      const seen = new Set((await db.query("SELECT DISTINCT location FROM screen_coverage WHERE project_id=$1 AND surface='web'", [p.id])).rows.map(r => r.location));
      const missing = t.routeSeeds.filter((r: string) => !seen.has(r));
      if (missing.length) gaps.push({project: p.name, target: t.id, neverVisited: missing.slice(0, 50)});
    }
  const api = await q(`SELECT (j.result->'details'->>'liveOperations')::int AS "liveOperations",
      (SELECT count(DISTINCT a.details->'probe'->>'location')::int FROM job_assertions a JOIN jobs k ON k.id=a.job_id
        WHERE k.project_id=j.project_id AND a.details->'probe'->>'surface'='api' AND a.recorded_at > now() - make_interval(days => $1)) AS "probedLocations",
      p.name AS project
    FROM jobs j JOIN projects p ON p.id=j.project_id WHERE j.engine='api-contract' AND j.status IN ('passed','failed') ${scope('j')}
    ORDER BY j.created_at DESC LIMIT 1`);

  const totals = (await q(`SELECT count(*)::int AS jobs, count(*) FILTER (WHERE status='failed')::int AS failed, count(*) FILTER (WHERE status IN ('blocked','interrupted'))::int AS blocked
    FROM jobs j WHERE j.created_at > now() - make_interval(days => $1) ${scope('j')}`))[0];
  const incidents = (await q(`SELECT count(*) FILTER (WHERE first_seen_at > now() - make_interval(days => $1))::int AS opened,
      count(*) FILTER (WHERE status='resolved' AND updated_at > now() - make_interval(days => $1))::int AS resolved,
      count(*) FILTER (WHERE status NOT IN ('resolved','dismissed'))::int AS "openNow"
    FROM incidents i WHERE true ${scope('i')}`))[0];
  return {generatedAt: new Date().toISOString(), windowDays: days, project: opts.project ?? null, totals, incidents,
    signals: {dismissed, flaky, engines, models, coverage: {screens: stale, neverVisitedRouteSeeds: gaps, api: api[0] ?? null}},
    notInstrumented: ['per-job worker RSS (only whole-process soak samples exist)']};
}

/** Short Markdown rendering for the terminal or a review note. */
export function digestMarkdown(d: Awaited<ReturnType<typeof buildDigest>>) {
  const rows = (items: any[], cols: string[]) => items.length ? ['| ' + cols.join(' | ') + ' |', '|' + cols.map(() => '---').join('|') + '|', ...items.map(i => '| ' + cols.map(c => String(i[c] ?? '').replace(/\|/g, '/').slice(0, 80)).join(' | ') + ' |')].join('\n') : '_none_';
  const s = d.signals;
  return [`# Signal digest (${d.windowDays} days${d.project ? ', ' + d.project : ''})`, '',
    `Jobs ${d.totals.jobs} (failed ${d.totals.failed}, blocked/interrupted ${d.totals.blocked}); incidents opened ${d.incidents.opened}, resolved ${d.incidents.resolved}, open now ${d.incidents.openNow}.`, '',
    '## 1. Most-dismissed findings (detector tuning)', rows(s.dismissed, ['defectClass', 'source', 'count', 'occurrences', 'latestReason']), '',
    '## 2. Flaky probes (pass/fail flips)', rows(s.flaky, ['surface', 'location', 'deviceProfile', 'defectClass', 'flips', 'runs']), '',
    '## 3. Slowest engines', rows(s.engines, ['engine', 'runs', 'medianSeconds', 'p95Seconds', 'blockedOrInterrupted']), '',
    '## 4. Free-model health', rows(s.models, ['model', 'attempts', 'ok', 'rateLimited', 'accountQuota', 'otherTransient', 'verdictMisses', 'errors', 'probes', 'usd']), '',
    '## 5. Coverage gaps', rows(s.coverage.screens, ['surface', 'locations', 'notVisitedInWindow']), '',
    ...s.coverage.neverVisitedRouteSeeds.map(g => `- ${g.project}/${g.target}: ${g.neverVisited.length} seeded route(s) never visited (e.g. ${g.neverVisited.slice(0, 3).join(', ')})`),
    s.coverage.api ? `- API (${s.coverage.api.project}): ${s.coverage.api.probedLocations} distinct API probe locations in the window vs ${s.coverage.api.liveOperations} live operations.` : '',
    '', `Not instrumented: ${d.notInstrumented.join('; ')}.`].join('\n');
}
