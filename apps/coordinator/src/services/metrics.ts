import {isSubscriptionModel, providerOf} from '../../../../packages/contracts/src/models.ts';

/**
 * Pipeline telemetry for `GET /metrics` (Prometheus text format 0.0.4), read only from columns that exist today.
 *
 * Durations are derived only where a timestamp really marks the transition:
 *  - queued age uses `jobs.updated_at`: every write to a queued job's row is either the enqueue itself (insert,
 *    operator retry, lease-expiry or device-interrupt requeue) or moves it out of `queued`, so for a queued job
 *    `updated_at` is when its current wait began.
 *  - running age and first-attempt queue wait use the `leased` job event, inserted in the same transaction that sets
 *    `status='running'`. `jobs.updated_at` of a running job is bumped by every heartbeat and is never used for it.
 * There is no finish timestamp, so no run-duration metric is emitted.
 */

export type Labels = Record<string, string | number | null | undefined>;
export type Sample = {labels?: Labels; value: number | string | null | undefined};
export type MetricFamily = {name: string; help: string; type: 'gauge' | 'counter'; samples: Sample[]};
type Query = {query: (sql: string, params?: unknown[]) => Promise<{rows: any[]}>};

const LABEL_MAX = 128;

/** Escape a label value per the text format: backslash, double quote and line feed. Long values are truncated. */
export function escapeLabelValue(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return [...s].slice(0, LABEL_MAX).join('').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** Format a sample value: integers as-is, floats rounded to 6 decimals, non-finite as NaN/+Inf/-Inf. */
export function formatValue(value: unknown): string {
  const n = typeof value === 'number' ? value : value === null || value === undefined || value === '' ? NaN : Number(value);
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 1e6) / 1e6);
}

const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function formatLabels(labels: Labels = {}): string {
  const parts = Object.entries(labels).map(([k, v]) => {
    if (!LABEL_NAME.test(k)) throw Error('Invalid metric label name ' + k);
    return `${k}="${escapeLabelValue(v)}"`;
  });
  return parts.length ? `{${parts.join(',')}}` : '';
}

/** Render metric families as text-format lines. A family without samples still gets its HELP and TYPE lines. */
export function renderMetrics(families: MetricFamily[]): string[] {
  const lines: string[] = [];
  for (const f of families) {
    lines.push(`# HELP ${f.name} ${f.help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')}`, `# TYPE ${f.name} ${f.type}`);
    for (const s of f.samples) lines.push(`${f.name}${formatLabels(s.labels)} ${formatValue(s.value)}`);
  }
  return lines;
}

const modelProvider = (model: string) => (isSubscriptionModel(model) ? model.split(':')[0] + '-subscription' : providerOf(model));

type Collector = {id: string; sql: string; families: (rows: any[]) => MetricFamily[]};

export const PIPELINE_COLLECTORS: Collector[] = [
  {
    id: 'jobs_by_engine',
    sql: 'SELECT engine, status, count(*)::int AS count FROM jobs GROUP BY engine, status ORDER BY count DESC LIMIT 200',
    families: rows => [{name: 'testingagent_jobs_by_engine', help: 'Number of jobs by engine and state', type: 'gauge',
      samples: rows.map(r => ({labels: {engine: r.engine, status: r.status}, value: r.count}))}],
  },
  {
    id: 'queue',
    sql: `SELECT engine, COALESCE(lane,'none') AS lane, count(*)::int AS count, EXTRACT(EPOCH FROM now()-min(updated_at))::float8 AS oldest
          FROM jobs WHERE status='queued' GROUP BY engine, COALESCE(lane,'none') ORDER BY count DESC LIMIT 100`,
    families: rows => {
      const oldest = new Map<string, number>();
      for (const r of rows) oldest.set(r.lane, Math.max(oldest.get(r.lane) ?? 0, Number(r.oldest)));
      return [
        {name: 'testingagent_queued_jobs', help: 'Number of queued jobs by engine and lane', type: 'gauge',
          samples: rows.map(r => ({labels: {engine: r.engine, lane: r.lane}, value: r.count}))},
        {name: 'testingagent_queued_job_oldest_age_seconds', help: 'Seconds the longest-waiting queued job has waited since it was (re)queued, by lane', type: 'gauge',
          samples: [...oldest].sort(([a], [b]) => a.localeCompare(b)).map(([lane, value]) => ({labels: {lane}, value}))},
      ];
    },
  },
  {
    id: 'running',
    sql: `SELECT count(*)::int AS count, EXTRACT(EPOCH FROM now()-min(l.leased_at))::float8 AS oldest
          FROM (SELECT e.job_id, max(e.created_at) AS leased_at FROM job_events e JOIN jobs j ON j.id=e.job_id AND j.status='running'
                WHERE e.kind='leased' GROUP BY e.job_id) l`,
    families: rows => {
      const r = rows[0];
      return [{name: 'testingagent_running_job_oldest_age_seconds', help: 'Seconds since the longest-running job was leased (from its latest leased job event); absent when nothing runs', type: 'gauge',
        samples: r && Number(r.count) > 0 ? [{value: r.oldest}] : []}];
    },
  },
  {
    id: 'first_queue_wait',
    sql: `SELECT lane, count(*)::int AS jobs, percentile_cont(0.5) WITHIN GROUP (ORDER BY wait) AS p50,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY wait) AS p95, max(wait) AS max
          FROM (SELECT COALESCE(j.lane,'none') AS lane, EXTRACT(EPOCH FROM min(e.created_at)-j.created_at)::float8 AS wait
                FROM jobs j JOIN job_events e ON e.job_id=j.id AND e.kind='leased'
                WHERE j.created_at > now()-interval '24 hours' GROUP BY j.id) w
          GROUP BY lane ORDER BY lane LIMIT 20`,
    families: rows => [
      {name: 'testingagent_job_first_queue_wait_seconds', help: 'Creation-to-first-lease wait of jobs created in the last 24h that have been leased, by lane and quantile', type: 'gauge',
        samples: rows.flatMap(r => [['0.5', r.p50], ['0.95', r.p95], ['1', r.max]].map(([quantile, value]) => ({labels: {lane: r.lane, quantile}, value})))},
      {name: 'testingagent_job_first_queue_wait_jobs', help: 'Jobs created in the last 24h that have been leased at least once, by lane', type: 'gauge',
        samples: rows.map(r => ({labels: {lane: r.lane}, value: r.jobs}))},
    ],
  },
  {
    id: 'workers',
    sql: `SELECT COALESCE(capabilities->>'site','unknown') AS site, COALESCE(capabilities->>'platform','unknown') AS platform, revoked, count(*)::int AS count
          FROM workers GROUP BY 1, 2, 3 ORDER BY count DESC LIMIT 50`,
    families: rows => [{name: 'testingagent_workers', help: 'Registered workers by reported site, platform and revocation', type: 'gauge',
      samples: rows.map(r => ({labels: {site: r.site, platform: r.platform, revoked: r.revoked ? 'true' : 'false'}, value: r.count}))}],
  },
  {
    id: 'worker_last_seen',
    sql: `SELECT name, COALESCE(capabilities->>'site','unknown') AS site, EXTRACT(EPOCH FROM now()-last_seen)::float8 AS age
          FROM workers WHERE NOT revoked ORDER BY last_seen DESC LIMIT 50`,
    families: rows => [{name: 'testingagent_worker_last_seen_seconds', help: 'Seconds since each non-revoked worker last joined or heartbeated (50 most recent)', type: 'gauge',
      samples: rows.map(r => ({labels: {worker: r.name, site: r.site}, value: r.age}))}],
  },
  {
    id: 'model_usage',
    sql: `SELECT model, status, count(*)::int AS calls, COALESCE(SUM(COALESCE(actual_usd,reserved_usd)),0)::float8 AS spend,
                 COALESCE(SUM(input_tokens),0)::float8 AS input_tokens, COALESCE(SUM(output_tokens),0)::float8 AS output_tokens
          FROM model_usage GROUP BY model, status ORDER BY spend DESC, calls DESC LIMIT 100`,
    families: rows => {
      const spend = new Map<string, number>();
      for (const r of rows) spend.set(r.model, (spend.get(r.model) ?? 0) + Number(r.spend));
      const labels = (model: string) => ({provider: modelProvider(String(model)), model});
      return [
        {name: 'testingagent_model_calls', help: 'Model calls recorded in model_usage by provider, model and status', type: 'gauge',
          samples: rows.map(r => ({labels: {...labels(r.model), status: r.status}, value: r.calls}))},
        {name: 'testingagent_model_spend_usd_by_model', help: 'Model spend in USD (actual, else reserved) by provider and model', type: 'gauge',
          samples: [...spend].map(([model, value]) => ({labels: labels(model), value}))},
        {name: 'testingagent_model_tokens', help: 'Model tokens recorded in model_usage by provider, model and direction', type: 'gauge',
          samples: rows.flatMap(r => [{labels: {...labels(r.model), status: r.status, direction: 'input'}, value: r.input_tokens}, {labels: {...labels(r.model), status: r.status, direction: 'output'}, value: r.output_tokens}])},
      ];
    },
  },
  {
    id: 'incidents',
    sql: `SELECT status, COALESCE(severity,'none') AS severity, count(*)::int AS count FROM incidents GROUP BY 1, 2 ORDER BY count DESC LIMIT 100`,
    families: rows => [{name: 'testingagent_incidents', help: 'Incidents by status and severity', type: 'gauge',
      samples: rows.map(r => ({labels: {status: r.status, severity: r.severity}, value: r.count}))}],
  },
];

/** Run each collector in turn; a failing query yields `collector_up 0` instead of breaking the endpoint. */
export async function collectPipelineMetrics(db: Query, collectors = PIPELINE_COLLECTORS): Promise<MetricFamily[]> {
  // Sequential on purpose: one pooled connection per scrape, not one per collector.
  const results: {id: string; ok: boolean; families: MetricFamily[]}[] = [];
  for (const c of collectors) {
    try {
      results.push({id: c.id, ok: true, families: c.families((await db.query(c.sql)).rows)});
    } catch {
      results.push({id: c.id, ok: false, families: []});
    }
  }
  return [
    ...results.flatMap(r => r.families),
    {name: 'testingagent_metrics_collector_up', help: '1 when the pipeline metrics query succeeded on this scrape, 0 when it failed', type: 'gauge',
      samples: results.map(r => ({labels: {collector: r.id}, value: r.ok ? 1 : 0}))},
  ];
}
