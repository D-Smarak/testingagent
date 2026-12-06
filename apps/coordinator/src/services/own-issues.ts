import crypto from 'node:crypto';
import {
  OPEN_OWN_ISSUE_STATES, ownIssueFor, type OwnIssueReport, type OwnIssueUpdate,
} from '../../../../packages/contracts/src/index.ts';
import {redact} from '../config.ts';

/**
 * D-42 self-report: issues of TestingAgent itself (`testingagent_issues`, classification `testingagent-issue`).
 * A repeat of the same fingerprint merges and counts; a repeat of a `fixed` issue reopens it as `new` (a regression of
 * the fix, `reopen_count` + 1). Errors are redacted before storage; the fingerprint never contains user data.
 */
type Q = {query: (sql: string, params?: unknown[]) => Promise<{rows: any[]; rowCount?: number | null}>};

export const ownIssueFingerprint = (report: Pick<OwnIssueReport, 'key'>) => crypto.createHash('sha256').update(report.key).digest('hex');

const cleanError = (text: string) => redact(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').slice(0, 1000);

export type RecordedOwnIssue = {id: string; fingerprint: string; kind: string; occurrenceCount: number; state: string; reopened: boolean; created: boolean};

/** Insert or merge one occurrence. Returns undefined only when the store did not answer with a row. */
export async function recordOwnIssue(q: Q, report: OwnIssueReport, ctx: {jobId?: string | null; projectId?: string | null} = {}): Promise<RecordedOwnIssue | undefined> {
  const fingerprint = ownIssueFingerprint(report);
  const error = cleanError(report.error);
  const r = await q.query(
    `WITH prev AS (SELECT state FROM testingagent_issues WHERE fingerprint=$2 FOR UPDATE)
     INSERT INTO testingagent_issues(id,fingerprint,kind,engine,site,title,last_error,first_job_id,last_job_id,last_project_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)
     ON CONFLICT(fingerprint) DO UPDATE SET
       occurrence_count=testingagent_issues.occurrence_count+1, last_seen_at=now(), updated_at=now(),
       last_error=excluded.last_error, last_job_id=COALESCE(excluded.last_job_id,testingagent_issues.last_job_id),
       last_project_id=COALESCE(excluded.last_project_id,testingagent_issues.last_project_id),
       reopen_count=testingagent_issues.reopen_count+CASE WHEN testingagent_issues.state='fixed' THEN 1 ELSE 0 END,
       state=CASE WHEN testingagent_issues.state='fixed' THEN 'new' ELSE testingagent_issues.state END
     RETURNING id, occurrence_count, state, (SELECT state FROM prev) AS previous_state`,
    [crypto.randomUUID(), fingerprint, report.kind, report.engine, report.site, report.title, error, ctx.jobId ?? null, ctx.projectId ?? null],
  );
  const row = r.rows[0];
  if (!row?.id) return undefined;
  await q.query('INSERT INTO testingagent_issue_occurrences(issue_id,job_id,error) VALUES($1,$2,$3)', [row.id, ctx.jobId ?? null, error]);
  return {id: row.id, fingerprint, kind: report.kind, occurrenceCount: Number(row.occurrence_count), state: row.state,
    reopened: row.previous_state === 'fixed', created: row.previous_state == null};
}

/**
 * File the job's own issue if it ended because of TestingAgent. Runs inside the result transaction under a savepoint:
 * a failure here never loses the job's result. Returns what was recorded, for the job event.
 */
export async function selfReportJob(c: Q, job: {id: string; project_id?: string | null; engine: string}, status: string, result: any) {
  const report = ownIssueFor(job, status, result);
  if (!report) return undefined;
  await c.query('SAVEPOINT own_issue');
  try {
    const recorded = await recordOwnIssue(c, report, {jobId: job.id, projectId: job.project_id ?? null});
    if (recorded) await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'testingagent_issue_recorded',$2)",
      [job.id, {issueId: recorded.id, kind: recorded.kind, fingerprint: recorded.fingerprint, occurrences: recorded.occurrenceCount}]);
    await c.query('RELEASE SAVEPOINT own_issue');
    return recorded;
  } catch (e) {
    await c.query('ROLLBACK TO SAVEPOINT own_issue').catch(() => {});
    console.error('Self-report failed:', redact(String(e)).slice(0, 200));
    return undefined;
  }
}

export async function listOwnIssues(q: Q, opts: {open?: boolean; limit?: number} = {}) {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  const where = opts.open ? 'WHERE state = ANY($2::text[])' : '';
  const params: unknown[] = opts.open ? [limit, [...OPEN_OWN_ISSUE_STATES]] : [limit];
  const issues = (await q.query(
    `SELECT id,fingerprint,classification,kind,engine,site,title,last_error,state,labels,fixed_commit,note,occurrence_count,reopen_count,
            first_job_id,last_job_id,last_project_id,first_seen_at,last_seen_at,updated_at
     FROM testingagent_issues ${where} ORDER BY (state='fixed'), last_seen_at DESC, occurrence_count DESC LIMIT $1`, params)).rows;
  const counts = Object.fromEntries((await q.query('SELECT state, count(*)::int AS n FROM testingagent_issues GROUP BY state')).rows.map(r => [r.state, Number(r.n)]));
  return {issues, counts: {new: counts.new ?? 0, labelled: counts.labelled ?? 0, fixing: counts.fixing ?? 0, fixed: counts.fixed ?? 0}};
}

export async function getOwnIssue(q: Q, id: string) {
  const issue = (await q.query('SELECT * FROM testingagent_issues WHERE id=$1', [id])).rows[0];
  if (!issue) return undefined;
  const occurrences = (await q.query('SELECT job_id,error,seen_at FROM testingagent_issue_occurrences WHERE issue_id=$1 ORDER BY seen_at DESC, id DESC LIMIT 20', [id])).rows;
  return {...issue, occurrences};
}

/** Move an issue through the lead's queue. `fixed` requires the fixing commit; leaving `fixed` clears it. */
export async function updateOwnIssue(q: Q, id: string, u: OwnIssueUpdate) {
  const r = await q.query(
    `UPDATE testingagent_issues SET state=$2, labels=COALESCE($3::jsonb,labels), note=COALESCE($4,note),
       fixed_commit=CASE WHEN $2='fixed' THEN $5 ELSE NULL END, updated_at=now()
     WHERE id=$1 RETURNING id,state,labels,fixed_commit,note`,
    [id, u.state, u.labels ? JSON.stringify(u.labels) : null, u.note === undefined ? null : redact(u.note), u.commit ?? null],
  );
  return r.rows[0];
}
