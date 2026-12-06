import crypto from 'node:crypto';
import type pg from 'pg';
import {assertionSchema, matchSuppression, normalizeSignature, type Assertion, type Probe, type Suppression} from '../../../../packages/contracts/src/index.ts';
import {audit} from './audit.ts';
import {autoClassifyIncident, classificationSettings} from './classification.ts';

const SEP = '\u001f';
const sha = (parts: string[]) => crypto.createHash('sha256').update(parts.join(SEP)).digest('hex');

/** Probe identity: where and what was checked. Computed server-side from the job's own project/environment. */
export function probeKeyFor(projectId: string, environmentId: string | null, probe: Probe) {
  return sha(['v2', projectId, environmentId ?? 'legacy-local', probe.surface, probe.location, probe.deviceProfile, probe.defectClass]);
}
/** Defect identity: probe plus normalized signature. */
export function fingerprintFor(probeKey: string, probe: Probe, signature?: string) {
  return sha(['v2', probeKey, normalizeSignature(signature || probe.defectClass)]);
}

export function parseAssertions(raw: unknown): Assertion[] {
  if (raw === undefined) return [];
  return assertionSchema.array().max(5000).parse(raw);
}

type Job = {id: string; project_id: string; environment_id: string | null};

/**
 * Record per-probe outcomes. Failures upsert/reopen deduplicated incidents. A pass resolves
 * only open v2 incidents with the SAME probe key, and only when `resolvePasses` (evidence complete).
 */
/**
 * Probe keys that may be resolved by this job: at least one pass and no failed/blocked assertion for the
 * same probe anywhere in the job, regardless of order (a fail followed by a pass must not close the
 * incident the fail just opened). Skipped assertions are neutral.
 */
export function conclusivePassKeys(job: Job, assertions: Assertion[]) {
  const passed = new Set<string>(), inconclusive = new Set<string>();
  for (const a of assertions) {
    const key = probeKeyFor(job.project_id, job.environment_id, a.probe);
    if (a.status === 'passed') passed.add(key);
    else if (a.status === 'failed' || a.status === 'blocked') inconclusive.add(key);
  }
  return new Set([...passed].filter(key => !inconclusive.has(key)));
}

export async function applyAssertions(c: pg.PoolClient, job: Job, assertions: Assertion[], opts: {resolvePasses: boolean}) {
  const summary = {failed: 0, passed: 0, resolved: 0, reopened: 0, heldOpen: 0, suppressed: 0};
  const resolvable = conclusivePassKeys(job, assertions), resolvedKeys = new Set<string>();
  const suppressions: Suppression[] = assertions.some(a => a.status === 'failed')
    ? (await c.query("SELECT config->'suppressions' AS s FROM projects WHERE id=$1", [job.project_id])).rows[0]?.s ?? [] : [];
  const classification = assertions.some(a => a.status === 'failed') ? await classificationSettings(c) : undefined;
  for (const a of assertions) {
    const probeKey = probeKeyFor(job.project_id, job.environment_id, a.probe);
    if (a.status === 'failed') {
      const fingerprint = fingerprintFor(probeKey, a.probe, a.signature);
      const title = (a.title || `${a.probe.defectClass} at ${a.probe.location} (${a.probe.deviceProfile})`).slice(0, 240);
      const details = {probe: a.probe, signature: a.signature?.slice(0, 2000), evidenceRefs: a.evidenceRefs ?? [], jobId: job.id, ...(a.feature ? {feature: a.feature} : {})};
      const row = (
        await c.query(
          `INSERT INTO incidents(id,project_id,job_id,fingerprint,title,status,kanban_stage,details,fingerprint_version,environment_id,surface,location,device_profile,defect_class,signature,probe_key,severity,occurrence_count,first_seen_at,last_seen_at,last_job_id)
           VALUES($1,$2,$3,$4,$5,'detected','triage',$6,2,$7,$8,$9,$10,$11,$12,$13,$14,1,now(),now(),$3)
           ON CONFLICT(fingerprint) DO UPDATE SET
             job_id=excluded.job_id, last_job_id=excluded.last_job_id, details=excluded.details,
             severity=COALESCE($15, incidents.severity), title=CASE WHEN $16 THEN excluded.title ELSE incidents.title END,
             occurrence_count=incidents.occurrence_count+1, last_seen_at=now(), updated_at=now(),
             reopen_count=incidents.reopen_count+CASE WHEN incidents.status='resolved' THEN 1 ELSE 0 END,
             resolved_by_job_id=CASE WHEN incidents.status='resolved' THEN NULL ELSE incidents.resolved_by_job_id END,
             kanban_stage=CASE WHEN incidents.status='resolved' THEN 'triage' ELSE incidents.kanban_stage END,
             status=CASE WHEN incidents.status='resolved' THEN 'detected' ELSE incidents.status END
           RETURNING id, (xmax<>0) AS existed, reopen_count`,
          [crypto.randomUUID(), job.project_id, job.id, fingerprint, title, details, job.environment_id, a.probe.surface, a.probe.location, a.probe.deviceProfile, a.probe.defectClass, a.signature ? normalizeSignature(a.signature) : null, probeKey, a.severity ?? 'P2', a.severity ?? null, !!a.title],
        )
      ).rows[0];
      await autoClassifyIncident(c, row.id, a.probe.defectClass, classification);
      // An owner-approved Spec Sheet suppression marks the incident dismissed (counted, audited, never silently dropped).
      const suppression = matchSuppression(suppressions, a.probe);
      if (suppression) {
        const changed = await c.query(
          `UPDATE incidents SET status='dismissed', kanban_stage='resolved', updated_at=now(), resolution=COALESCE(resolution,'{}')||jsonb_build_object('dismissedBy','spec-sheet','suppression',$2::text,'reason',$3::text,'approvedBy',$4::text,'approvedAt',$5::text)
           WHERE id=$1 AND status<>'dismissed' RETURNING id`, [row.id, suppression.id, suppression.reason, suppression.approvedBy, suppression.approvedAt]);
        if (changed.rowCount) await audit(c, 'spec-sheet', 'incident.suppress', row.id, {suppression: suppression.id, jobId: job.id});
        summary.suppressed++;
      }
      await c.query('INSERT INTO incident_occurrences(incident_id,job_id,summary) VALUES($1,$2,$3)', [row.id, job.id, {title, severity: a.severity ?? 'P2', ...(suppression ? {suppression: suppression.id} : {})}]);
      await c.query('INSERT INTO job_assertions(job_id,probe_key,status,fingerprint,details) VALUES($1,$2,$3,$4,$5)', [job.id, probeKey, 'failed', fingerprint, {probe: a.probe, incidentId: row.id}]);
      summary.failed++;
    } else {
      await c.query('INSERT INTO job_assertions(job_id,probe_key,status,details) VALUES($1,$2,$3,$4)', [job.id, probeKey, a.status, {probe: a.probe}]);
      if (a.status === 'passed') {
        summary.passed++;
        if (!resolvable.has(probeKey)) summary.heldOpen++;
        else if (opts.resolvePasses && !resolvedKeys.has(probeKey)) {
          resolvedKeys.add(probeKey);
          summary.resolved += await resolveProbe(c, job, probeKey);
        }
      }
    }
  }
  return summary;
}

export async function resolveProbe(c: pg.PoolClient, job: Job, probeKey: string) {
  const r = await c.query(
    `UPDATE incidents SET status='resolved', kanban_stage='resolved', resolved_by_job_id=$2::uuid, updated_at=now(),
       resolution=COALESCE(resolution,'{}')||jsonb_build_object('verificationJob',$2::text,'probeKey',$3::text)
     WHERE project_id=$1 AND probe_key=$3 AND fingerprint_version=2 AND status NOT IN ('resolved', 'dismissed')
       AND NOT EXISTS (SELECT 1 FROM job_assertions ja WHERE ja.job_id=$2::uuid AND ja.probe_key=$3 AND ja.status IN ('failed','blocked'))`,
    [job.project_id, job.id, probeKey],
  );
  return r.rowCount ?? 0;
}

/** Apply deferred passes once pending evidence has been durably recovered. */
export async function resolveDeferredPasses(c: pg.PoolClient, job: Job, assertions: Assertion[]) {
  let resolved = 0;
  for (const key of conclusivePassKeys(job, assertions)) resolved += await resolveProbe(c, job, key);
  return resolved;
}

/**
 * Phase 1 semantics, narrowed: a passing job resolves only v1 incidents whose originating job
 * used the same engine, the same input.case and the same environment. (The former project-wide
 * resolution of every `verified` incident on any Playwright/Maestro pass has been removed.)
 */
export async function resolveLegacy(c: pg.PoolClient, job: {id: string; project_id: string; engine: string; input: any; environment_id: string | null}, summary: string) {
  const r = await c.query(
    `UPDATE incidents i SET status='resolved', kanban_stage='resolved', resolved_by_job_id=$2::uuid, updated_at=now(),
       resolution=COALESCE(i.resolution,'{}')||jsonb_build_object('verificationJob',$2::text,'summary',$3::text)
     FROM jobs original
     WHERE i.job_id=original.id AND i.project_id=$1 AND i.status NOT IN ('resolved', 'dismissed') AND i.fingerprint_version=1
       AND original.engine=$4 AND COALESCE(original.input->>'case','')=$5
       AND original.environment_id IS NOT DISTINCT FROM $6::uuid`,
    [job.project_id, job.id, summary, job.engine, String(job.input?.case || ''), job.environment_id],
  );
  return r.rowCount ?? 0;
}
