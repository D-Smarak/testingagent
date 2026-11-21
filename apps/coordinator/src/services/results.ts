import crypto from 'node:crypto';
import type pg from 'pg';
import {digest} from '../config.ts';
import {applyAssertions, parseAssertions, resolveDeferredPasses, resolveLegacy} from './incidents.ts';
import {recordDiagnoses, recordUxReviews} from './analysis.ts';
import {recordTargetHealth} from './scheduler.ts';
import {ENGINE_POLICY, investigationReportSchema, liveApiInventorySchema} from '../../../../packages/contracts/src/index.ts';

export const REQUIRED_REPAIR_EVIDENCE = ['repair.patch', 'before-checks.log', 'after-checks.log', 'independent-review.json', 'verified-screen.png'];

/**
 * Transactionally record a fenced worker result. Behavior for Phase 1 engines is preserved,
 * except that unrelated passing jobs can no longer resolve incidents (see services/incidents.ts).
 */
export async function completeJob(c: pg.PoolClient, job: any, clean: any, fence: string) {
  // Investigations currently publish observations and interpretations. They have no incident-producing probes.
  if (job.engine === 'investigate') {
    const report = investigationReportSchema.safeParse(clean.details?.investigation);
    const passed = clean.status === 'passed' && report.success && report.data.status === 'answered' && report.data.claims.length > 0;
    clean = {...clean, status: passed ? 'passed' : 'blocked', assertions: []};
  }
  const assertions = parseAssertions(clean.assertions);
  // Model-class engines (diagnose, ux-review) analyse existing evidence. Their own crash is not a product defect:
  // it is recorded as blocked, so it can neither open a Phase 1 incident nor queue an automatic repair.
  if ((ENGINE_POLICY as Record<string, string>)[job.engine] === 'model' && clean.status === 'failed' && !assertions.length)
    clean = {...clean, status: 'blocked', details: {...clean.details, engineError: true}};
  const recoverable = clean.details?.recoverableDevice && job.attempts < job.max_attempts;
  const completed = await c.query(
    "UPDATE jobs SET status=$2,result=$3,lease_until=NULL,updated_at=now() WHERE id=$1 AND fence=$4 AND status='running' RETURNING id",
    [job.id, recoverable ? 'queued' : clean.status, clean, fence],
  );
  if (!completed.rowCount) throw Error('Job already completed or no longer owned');
  if (clean.details?.recoverableDevice)
    await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'device_interrupted',$2)", [job.id, {retryScheduled: job.attempts < job.max_attempts}]);
  await c.query('DELETE FROM resource_leases WHERE job_id=$1 AND fence=$2', [job.id, fence]);
  await c.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1', [job.id]);

  // Phase A: per-probe assertions drive deduplicated v2 incidents.
  if (assertions.length) {
    const evidenceComplete = !clean.details?.evidencePending;
    const summary = await applyAssertions(c, job, assertions, {resolvePasses: evidenceComplete && clean.status !== 'blocked'});
    await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'assertions_recorded',$2)", [job.id, summary]);
  }

  // Coverage of routes/screens/operations (Phase A environments only).
  if (job.environment_id && Array.isArray(clean.coverage))
    for (const cov of clean.coverage.slice(0, 2000)) {
      if (typeof cov?.location !== 'string' || typeof cov?.surface !== 'string') continue;
      await c.query(
        `INSERT INTO screen_coverage(project_id,environment_id,surface,location,device_profile,last_visited_at,visit_count,last_job_id,content_hash,discovered_by)
         VALUES($1,$2,$3,$4,$5,now(),1,$6,$7,$8)
         ON CONFLICT(project_id,environment_id,surface,location,device_profile) DO UPDATE SET last_visited_at=now(),visit_count=screen_coverage.visit_count+1,last_job_id=excluded.last_job_id,content_hash=COALESCE(excluded.content_hash,screen_coverage.content_hash)`,
        [job.project_id, job.environment_id, cov.surface.slice(0, 40), cov.location.slice(0, 300), String(cov.deviceProfile ?? 'any').slice(0, 80), job.id, cov.contentHash ?? null, job.engine === 'web' && clean.details?.mode === 'explore' ? 'explorer' : 'scenario'],
      );
    }

  // Phase 1: one incident per failing job without assertions.
  const modelEngine = (ENGINE_POLICY as Record<string, string>)[job.engine] === 'model';
  // A worker-side precheck that found the target down is infrastructure, not a product defect: breaker, no incident.
  const targetDown = clean.details?.targetDown === true;
  if (job.environment_id && (targetDown || clean.details?.targetChecked === true)) await recordTargetHealth(c, job.environment_id, targetDown, clean.summary);
  if (clean.status !== 'passed' && job.engine !== 'repair' && !modelEngine && !targetDown && !assertions.length) {
    const fingerprint = digest(job.project_id + ':' + job.engine + ':' + String(job.input.case || clean.summary).slice(0, 200) + (job.environment_id ? ':' + job.environment_id : ''));
    await c.query(
      "INSERT INTO incidents(id,project_id,job_id,fingerprint,title,status,details,environment_id,last_job_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$3) ON CONFLICT(fingerprint) DO UPDATE SET job_id=excluded.job_id,last_job_id=excluded.last_job_id,details=excluded.details,occurrence_count=incidents.occurrence_count+1,last_seen_at=now(),status=CASE WHEN incidents.status='resolved' THEN 'detected' ELSE incidents.status END,updated_at=now()",
      [crypto.randomUUID(), job.project_id, job.id, fingerprint, String(clean.summary).slice(0, 240), clean.status === 'blocked' ? 'blocked' : 'detected', clean, job.environment_id],
    );
  }

  if (job.engine !== 'repair' && !modelEngine && clean.status === 'failed') await maybeQueueAutoRepair(c, job);
  if (clean.status === 'passed' && job.engine !== 'repair') await resolveLegacy(c, job, String(clean.summary));
  if (job.engine === 'repair') await recordRepair(c, job, clean);
  if (job.engine === 'diagnose') await recordDiagnoses(c, job, clean);
  if (job.engine === 'ux-review') await recordUxReviews(c, job, clean);
  if (job.engine === 'api-contract' && job.environment_id) {
    const inventory = liveApiInventorySchema.safeParse(clean.details?.inventory);
    if (inventory.success) await c.query(
      `INSERT INTO api_operations(project_id,environment_id,method,path_template,source,source_ref,schema_sha256)
       SELECT DISTINCT ON (operation->>'method',operation->>'path') $1,$2,operation->>'method',operation->>'path','live-schema',
           schema->>'schemaPath',schema->>'schemaSha256'
       FROM jsonb_array_elements($3::jsonb) schema CROSS JOIN LATERAL jsonb_array_elements(schema->'operations') operation
       ORDER BY operation->>'method',operation->>'path',schema->>'schemaPath'
       ON CONFLICT (project_id,environment_id,method,path_template,source) DO UPDATE SET
         last_seen_at=now(), source_ref=excluded.source_ref, schema_sha256=excluded.schema_sha256`,
      [job.project_id, job.environment_id, JSON.stringify(inventory.data)]);
  }
  if (clean.status === 'passed')
    await c.query("UPDATE incidents SET status='resolved',resolution=$2,resolved_by_job_id=$1,updated_at=now() WHERE job_id=$1 AND details->'details'->>'interrupted'='true'", [job.id, clean]);
}

async function maybeQueueAutoRepair(c: pg.PoolClient, job: any) {
  const project = (await c.query('SELECT config FROM projects WHERE id=$1', [job.project_id])).rows[0]?.config;
  if (!(project?.autoRepair && project.repairPolicy !== 'report' && project.sourcePath && project.testCommand?.length)) return;
  const incident = (await c.query('SELECT id FROM incidents WHERE job_id=$1', [job.id])).rows[0];
  if (!incident) return;
  const count = Number((await c.query('SELECT count(*) FROM repair_attempts WHERE incident_id=$1', [incident.id])).rows[0].count);
  if (count < 2)
    await c.query("INSERT INTO jobs(id,project_id,engine,input,device_id,environment_id) VALUES($1,$2,'repair',$3,$4,$5)", [crypto.randomUUID(), job.project_id, {incidentId: incident.id, automatic: true}, job.device_id, job.environment_id]);
}

async function recordRepair(c: pg.PoolClient, job: any, clean: any) {
  const incidentId = job.input.incidentId;
  if (clean.status !== 'passed' && incidentId)
    await c.query("UPDATE incidents SET status='blocked',details=details||jsonb_build_object('lastRepairAttempt',$2::jsonb),updated_at=now() WHERE id=$1 AND project_id=$3", [incidentId, JSON.stringify(clean), job.project_id]);
  await c.query('INSERT INTO repair_attempts(id,incident_id,job_id,result) VALUES($1,$2,$3,$4)', [crypto.randomUUID(), incidentId || null, job.id, clean]);
  if (clean.status === 'passed' && clean.details?.verified === true && incidentId) {
    const resolved = await c.query(
      "UPDATE incidents SET status=CASE WHEN ($2::jsonb->'details'->>'deploymentVerified')='true' THEN 'resolved' ELSE 'verified' END,resolution=$2,updated_at=now() WHERE id=$1 AND project_id=$3 RETURNING id",
      [incidentId, clean, job.project_id],
    );
    if (resolved.rowCount)
      await c.query('INSERT INTO lessons(id,project_id,incident_id,content,verified) VALUES($1,$2,$3,$4,true)', [
        crypto.randomUUID(), job.project_id, incidentId, JSON.stringify(clean.details?.learning || {summary: clean.summary, reviewModel: clean.details?.reviewModel}),
      ]);
  }
}

/** Promote a blocked-for-evidence result to passed once every artifact is durably available. */
export async function finalizeEvidence(c: pg.PoolClient, job: any, candidate: any) {
  const updated = await c.query("UPDATE jobs SET status='passed',result=$2,updated_at=now() WHERE id=$1 AND status='blocked' RETURNING id", [job.id, candidate]);
  if (!updated.rowCount) throw Error('Result state changed');
  await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'evidence_recovered','{}')", [job.id]);
  const assertions = job.engine === 'investigate' ? [] : parseAssertions(candidate.assertions);
  if (assertions.length) await resolveDeferredPasses(c, job, assertions);
  if (job.engine === 'repair' && candidate.details?.verified && job.input.incidentId) {
    await c.query('UPDATE incidents SET status=$2,resolution=$3,updated_at=now() WHERE id=$1 AND project_id=$4', [job.input.incidentId, candidate.details.deploymentVerified ? 'resolved' : 'verified', candidate, job.project_id]);
    await c.query('UPDATE repair_attempts SET result=$2 WHERE job_id=$1', [job.id, candidate]);
    await c.query('INSERT INTO lessons(id,project_id,incident_id,content,verified) VALUES($1,$2,$3,$4,true)', [crypto.randomUUID(), job.project_id, job.input.incidentId, JSON.stringify(candidate.details.learning || {summary: candidate.summary})]);
  }
}
