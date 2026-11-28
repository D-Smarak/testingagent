import type pg from 'pg';
import {DeleteObjectCommand, type S3Client} from '@aws-sdk/client-s3';
import {setting} from '../db/settings.ts';
import {audit} from './audit.ts';

/**
 * Evidence retention (A5). Eligible for pruning (object deleted, row kept with `pruned_at`):
 *  - `standard` artifacts of passed jobs older than `standardDays` that no open incident, diagnosis or UX cache uses;
 *  - artifacts of jobs whose incidents are all resolved/dismissed for longer than `incidentGraceDays`.
 * Never pruned: `phase1-preserved` artifacts, anything still referenced by an open incident, evidence of the newest
 * finished job per (project, engine), flutter-build outputs (local APK identity), and evidence not yet durably uploaded
 * (its row is not `available`). `plan` is a dry run with the same query; `run` executes it.
 */
export type RetentionPolicy = {standardDays: number; incidentGraceDays: number};
export type RetentionScope = {projectName?: string; standardDays?: number; limit?: number; scheduledOnly?: boolean};

export async function retentionPlan(db: pg.Pool | pg.PoolClient, scope: RetentionScope = {}) {
  const stored: RetentionPolicy = {standardDays: 7, incidentGraceDays: 30, ...((await setting('retention', db)) ?? {})};
  const policy = {...stored, ...(scope.standardDays !== undefined ? {standardDays: scope.standardDays} : {})};
  const rows = (await db.query(
    `WITH newest AS (SELECT DISTINCT ON (project_id, engine) id FROM jobs WHERE status IN ('passed','failed','blocked') ORDER BY project_id, engine, updated_at DESC),
     incident_jobs AS (SELECT job_id AS id, bool_or(status NOT IN ('resolved','dismissed')) AS open, max(updated_at) AS last FROM incidents WHERE job_id IS NOT NULL GROUP BY job_id
                       UNION ALL SELECT last_job_id, bool_or(status NOT IN ('resolved','dismissed')), max(updated_at) FROM incidents WHERE last_job_id IS NOT NULL GROUP BY last_job_id)
     SELECT a.id, a.name, a.size, a.object_key, a.retention_class, j.id AS job_id, j.engine, j.status, p.name AS project, a.created_at,
            (SELECT bool_or(open) FROM incident_jobs ij WHERE ij.id=j.id) AS incident_open, (SELECT max(last) FROM incident_jobs ij WHERE ij.id=j.id) AS incident_last
     FROM artifacts a JOIN jobs j ON j.id=a.job_id JOIN projects p ON p.id=j.project_id
     WHERE a.status='available' AND a.pruned_at IS NULL AND a.retention_class <> 'phase1-preserved'
       AND j.engine NOT IN ('flutter-build','apk-import') AND j.id NOT IN (SELECT id FROM newest)
       AND ($1::text IS NULL OR p.name=$1)
       AND (NOT $3::boolean OR j.schedule_run_id IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM ux_reviews u WHERE u.job_id=j.id)
     ORDER BY a.created_at LIMIT $2`, [scope.projectName ?? null, Math.min(scope.limit ?? 100000, 100000), scope.scheduledOnly === true])).rows;
  const now = Date.now(), day = 86400_000;
  const eligible = rows.filter(r => {
    if (r.incident_open) return false;
    if (r.incident_last) return now - new Date(r.incident_last).getTime() > policy.incidentGraceDays * day;
    return r.status === 'passed' && now - new Date(r.created_at).getTime() > policy.standardDays * day;
  });
  const keptReasons = {incidentOpen: rows.filter(r => r.incident_open).length, incidentGrace: rows.filter(r => !r.incident_open && r.incident_last && !eligible.includes(r)).length,
    notPassedOrTooNew: rows.filter(r => !r.incident_open && !r.incident_last && !eligible.includes(r)).length};
  const byProject: Record<string, {artifacts: number; bytes: number}> = {};
  for (const r of eligible) {
    const p = (byProject[r.project] ??= {artifacts: 0, bytes: 0});
    p.artifacts++;
    p.bytes += Number(r.size);
  }
  return {policy, scope: {project: scope.projectName ?? null, scheduledOnly: scope.scheduledOnly === true}, candidatesConsidered: rows.length, eligible: eligible.length, bytes: eligible.reduce((n, r) => n + Number(r.size), 0), byProject, keptReasons,
    items: eligible.map(r => ({id: r.id, name: r.name, size: Number(r.size), jobId: r.job_id, engine: r.engine, project: r.project, createdAt: r.created_at, objectKey: r.object_key}))};
}

export async function retentionRun(db: pg.Pool, s3: S3Client, bucket: string, scope: RetentionScope = {}) {
  const plan = await retentionPlan(db, scope);
  let pruned = 0, bytes = 0;
  const errors: string[] = [];
  for (const item of plan.items) {
    // Mark first (so a crash never leaves a row pointing at a deleted object), then delete the object.
    const marked = await db.query("UPDATE artifacts SET pruned_at=now(), status='pruned' WHERE id=$1 AND pruned_at IS NULL AND status='available' RETURNING id", [item.id]);
    if (!marked.rowCount) continue;
    try {
      await s3.send(new DeleteObjectCommand({Bucket: bucket, Key: item.objectKey}));
      pruned++;
      bytes += item.size;
    } catch (e) {
      errors.push(`${item.id}: ${String((e as Error).message).slice(0, 120)}`);
    }
  }
  await audit(db, 'retention', 'retention.run', plan.scope.project ?? 'all', {policy: plan.policy, eligible: plan.eligible, pruned, bytes, errors: errors.length});
  return {...plan, items: undefined, pruned, prunedBytes: bytes, errors};
}
