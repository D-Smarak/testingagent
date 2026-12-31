import crypto from 'node:crypto';
import type pg from 'pg';
import {digest} from '../config.ts';
import {applyAssertions, fingerprintFor, parseAssertions, probeKeyFor, resolveDeferredPasses, resolveLegacy} from './incidents.ts';
import {recordDiagnoses, recordUxReviews} from './analysis.ts';
import {recordTargetHealth} from './scheduler.ts';
import {selfReportJob} from './own-issues.ts';
import {
  ENGINE_POLICY,
  CORRELATED_LOG_NAME,
  catalogCoverageItemSchema,
  classifyFindings,
  infrastructureBlocked,
  investigationReportSchema,
  liveApiInventorySchema,
  correlationFindings,
  correlationPaths,
  correlationWindow,
  logCorrelationInputSchema,
  maxDataClass,
  needsLogCorrelation,
  ownerDecisionCardSchema,
  quarantinedTestPayloadSchema,
} from '../../../../packages/contracts/src/index.ts';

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
  const logFollowUp = job.engine === 'log-correlate';
  const assertions = logFollowUp ? [] : parseAssertions(clean.assertions);
  // Model-class engines (diagnose, ux-review) analyse existing evidence. Their own crash is not a product defect:
  // it is recorded as blocked, so it can neither open a Phase 1 incident nor queue an automatic repair.
  if (((ENGINE_POLICY as Record<string, string>)[job.engine] === 'model' || logFollowUp) && clean.status === 'failed' && !assertions.length)
    clean = {...clean, status: 'blocked', details: {...clean.details, engineError: true}};
  const recoverable = !logFollowUp && clean.details?.recoverableDevice && job.attempts < job.max_attempts;
  const completed = await c.query(
    "UPDATE jobs SET status=$2,result=$3,lease_until=NULL,updated_at=now() WHERE id=$1 AND fence=$4 AND status='running' RETURNING id",
    [job.id, recoverable ? 'queued' : clean.status, clean, fence],
  );
  if (!completed.rowCount) throw Error('Job already completed or no longer owned');
  if (clean.details?.recoverableDevice)
    await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'device_interrupted',$2)", [job.id, {retryScheduled: job.attempts < job.max_attempts}]);
  await c.query('DELETE FROM resource_leases WHERE job_id=$1 AND fence=$2', [job.id, fence]);
  await c.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1', [job.id]);
  // D-42: a job that ended because of TestingAgent itself is filed as a `testingagent-issue` (a requeued retry has not
  // ended yet). App verdicts are never filed here; they become incidents below.
  if (!recoverable) await selfReportJob(c, job, clean.status, clean);
  if (logFollowUp) {
    // Pending uploads are retried by the existing worker spool and attached during evidence finalization.
    if (!clean.details?.evidencePending) await recordLogCorrelation(c, job, clean);
    return;
  }

  // Incidents describe the normal version of the app. A job on another commit (a comparison) neither opens nor closes
  // them; its findings stay in the job and in the comparison of its run.
  const otherVersion = job.input?.appVersion !== undefined;
  // Phase A: per-probe assertions drive deduplicated v2 incidents.
  if (assertions.length && !otherVersion) {
    const evidenceComplete = !clean.details?.evidencePending;
    const summary = await applyAssertions(c, job, assertions, {resolvePasses: evidenceComplete && !recoverable && clean.status !== 'blocked'});
    await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'assertions_recorded',$2)", [job.id, summary]);
  }

  // Coverage of routes/screens/operations (Phase A environments only).
  if (job.environment_id && Array.isArray(clean.coverage))
    for (const cov of clean.coverage.slice(0, 3000)) {
      if (typeof cov?.location !== 'string' || typeof cov?.surface !== 'string') continue;
      await c.query(
        `INSERT INTO screen_coverage(project_id,environment_id,surface,location,device_profile,last_visited_at,visit_count,last_job_id,content_hash,discovered_by)
         VALUES($1,$2,$3,$4,$5,now(),1,$6,$7,$8)
         ON CONFLICT(project_id,environment_id,surface,location,device_profile) DO UPDATE SET last_visited_at=now(),visit_count=screen_coverage.visit_count+1,last_job_id=excluded.last_job_id,content_hash=COALESCE(excluded.content_hash,screen_coverage.content_hash)`,
        [job.project_id, job.environment_id, cov.surface.slice(0, 40), cov.location.slice(0, 300), String(cov.deviceProfile ?? 'any').slice(0, 80), job.id, cov.contentHash ?? null, job.engine === 'mobile-explore' || job.engine === 'ios-explore' || (job.engine === 'web' && clean.details?.mode === 'explore') ? 'explorer' : 'scenario'],
      );
    }

  // M3/M4/M5 structured outputs: owner decision cards, quarantined tests, and unified catalog coverage.
  await recordQaPlatformOutputs(c, job, clean);

  // Phase 1: one incident per failing job without assertions.
  const modelEngine = (ENGINE_POLICY as Record<string, string>)[job.engine] === 'model';
  // A worker-side precheck that found the target down is infrastructure, not a product defect: breaker, no incident.
  const targetDown = clean.details?.targetDown === true;
  if (job.environment_id && (targetDown || clean.details?.targetChecked === true)) await recordTargetHealth(c, job.environment_id, targetDown, clean.summary);
  // Likewise a blocked result the worker attributed to a known infrastructure class (details.errorClass): no verdict was
  // produced, so it opens no incident (and, being blocked, never reaches maybeQueueAutoRepair below).
  const infraBlocked = infrastructureBlocked(clean);
  if (clean.status !== 'passed' && !otherVersion && job.engine !== 'repair' && !modelEngine && !targetDown && !infraBlocked && !assertions.length) {
    const fingerprint = digest(job.project_id + ':' + job.engine + ':' + String(job.input.case || clean.summary).slice(0, 200) + (job.environment_id ? ':' + job.environment_id : ''));
    await c.query(
      "INSERT INTO incidents(id,project_id,job_id,fingerprint,title,status,kanban_stage,details,environment_id,last_job_id) VALUES($1,$2,$3,$4,$5,$6,'triage',$7,$8,$3) ON CONFLICT(fingerprint) DO UPDATE SET job_id=excluded.job_id,last_job_id=excluded.last_job_id,details=excluded.details,occurrence_count=incidents.occurrence_count+1,last_seen_at=now(),status=CASE WHEN incidents.status='resolved' THEN 'detected' ELSE incidents.status END,kanban_stage=CASE WHEN incidents.status='resolved' THEN 'triage' ELSE incidents.kanban_stage END,updated_at=now()",
      [crypto.randomUUID(), job.project_id, job.id, fingerprint, String(clean.summary).slice(0, 240), clean.status === 'blocked' ? 'blocked' : 'detected', clean, job.environment_id],
    );
  }

  if (job.engine !== 'repair' && !modelEngine && !otherVersion && clean.status === 'failed') await maybeQueueAutoRepair(c, job);
  if (clean.status === 'passed' && !otherVersion && job.engine !== 'repair') await resolveLegacy(c, job, String(clean.summary));
  if (job.engine === 'repair') await recordRepair(c, job, clean);
  if (!recoverable && needsLogCorrelation(job, clean)) await queueLogCorrelation(c, job, clean);
  if (job.engine === 'diagnose') await recordDiagnoses(c, job, clean);
  if (job.engine === 'ux-review') await recordUxReviews(c, job, clean);
  if (job.engine === 'mobile-explore' && !recoverable && (clean.status === 'passed' || clean.status === 'failed')) {
    await maybeQueueAutoUxReview(c, job, clean);
  }
  if (job.engine === 'api-contract' && job.environment_id) {
    const inventory = liveApiInventorySchema.safeParse(clean.details?.inventory);
    if (inventory.success) {
      const invJson = JSON.stringify(inventory.data);
      await c.query(
        `INSERT INTO api_operations(project_id,environment_id,method,path_template,source,source_ref,schema_sha256)
         SELECT DISTINCT ON (operation->>'method',operation->>'path') $1,$2,operation->>'method',operation->>'path','live-schema',
             schema->>'schemaPath',schema->>'schemaSha256'
         FROM jsonb_array_elements($3::jsonb) schema CROSS JOIN LATERAL jsonb_array_elements(schema->'operations') operation
         ORDER BY operation->>'method',operation->>'path',schema->>'schemaPath'
         ON CONFLICT (project_id,environment_id,method,path_template,source) DO UPDATE SET
           last_seen_at=now(), source_ref=excluded.source_ref, schema_sha256=excluded.schema_sha256`,
        [job.project_id, job.environment_id, invJson],
      );
      await seedLiveApiCatalogCoverage(c, job, inventory.data);
    }
  }
  if (clean.status === 'passed')
    await c.query("UPDATE incidents SET status='resolved',kanban_stage='resolved',resolution=$2,resolved_by_job_id=$1,updated_at=now() WHERE job_id=$1 AND status NOT IN ('resolved','dismissed') AND details->'details'->>'interrupted'='true'", [job.id, clean]);
}

async function recordQaPlatformOutputs(c: pg.PoolClient, job: any, clean: any) {
  const details = clean?.details;

  if (Array.isArray(details?.decisionCards)) {
    for (const raw of details.decisionCards.slice(0, 100)) {
      const parsed = ownerDecisionCardSchema.safeParse(raw);
      if (!parsed.success) continue;
      const card = parsed.data;
      await c.query(
        `INSERT INTO decision_cards(
           id, project_id, environment_id, job_id, card_key, title, route, state_id,
           summary, minimal_steps, screenshot_ref, api_observation, brd_citation, choices
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::jsonb,$13,$14::jsonb)
         ON CONFLICT (project_id, card_key) DO UPDATE SET
           environment_id = COALESCE(excluded.environment_id, decision_cards.environment_id),
           job_id = excluded.job_id,
           title = excluded.title,
           route = excluded.route,
           state_id = excluded.state_id,
           summary = excluded.summary,
           minimal_steps = excluded.minimal_steps,
           screenshot_ref = COALESCE(excluded.screenshot_ref, decision_cards.screenshot_ref),
           api_observation = COALESCE(excluded.api_observation, decision_cards.api_observation),
           brd_citation = excluded.brd_citation,
           choices = excluded.choices,
           updated_at = now()`,
        [
          crypto.randomUUID(),
          job.project_id,
          job.environment_id ?? null,
          job.id,
          card.id,
          card.title,
          card.screen.route,
          card.screen.stateId,
          card.summary,
          JSON.stringify(card.minimalSteps),
          card.screenshotRef ?? null,
          card.apiObservation ? JSON.stringify(card.apiObservation) : null,
          card.brdCitation,
          JSON.stringify(card.choices),
        ],
      );
    }
  }

  if (Array.isArray(details?.quarantinedTests)) {
    for (const raw of details.quarantinedTests.slice(0, 100)) {
      const parsed = quarantinedTestPayloadSchema.safeParse(raw);
      if (!parsed.success) continue;
      const t = parsed.data;
      await c.query(
        `INSERT INTO quarantined_tests(
           id, project_id, environment_id, job_id, test_key, name, kind, format,
           device_profile, requires_auth, steps_count, original_steps, shrink_trials, content
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (project_id, test_key) DO UPDATE SET
           environment_id = COALESCE(excluded.environment_id, quarantined_tests.environment_id),
           job_id = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.job_id ELSE excluded.job_id END,
           name = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.name ELSE excluded.name END,
           kind = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.kind ELSE excluded.kind END,
           format = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.format ELSE excluded.format END,
           device_profile = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.device_profile ELSE excluded.device_profile END,
           requires_auth = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.requires_auth ELSE excluded.requires_auth END,
           steps_count = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.steps_count ELSE excluded.steps_count END,
           original_steps = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.original_steps ELSE COALESCE(excluded.original_steps, quarantined_tests.original_steps) END,
           shrink_trials = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.shrink_trials ELSE COALESCE(excluded.shrink_trials, quarantined_tests.shrink_trials) END,
           content = CASE WHEN quarantined_tests.status = 'promoted' THEN quarantined_tests.content ELSE excluded.content END,
           -- Changing generated test content invalidates any prior 3/3 replay verification so unverified code cannot bypass promotion.
           replay_trials = CASE WHEN quarantined_tests.status <> 'promoted' AND quarantined_tests.content IS DISTINCT FROM excluded.content THEN 0 ELSE quarantined_tests.replay_trials END,
           replay_passed = CASE WHEN quarantined_tests.status <> 'promoted' AND quarantined_tests.content IS DISTINCT FROM excluded.content THEN 0 ELSE quarantined_tests.replay_passed END,
           replay_runs = CASE WHEN quarantined_tests.status <> 'promoted' AND quarantined_tests.content IS DISTINCT FROM excluded.content THEN '[]'::jsonb ELSE quarantined_tests.replay_runs END,
           status = CASE WHEN quarantined_tests.status <> 'promoted' AND quarantined_tests.content IS DISTINCT FROM excluded.content THEN 'quarantined' ELSE quarantined_tests.status END,
           reviewed_at = CASE WHEN quarantined_tests.status <> 'promoted' AND quarantined_tests.content IS DISTINCT FROM excluded.content THEN NULL ELSE quarantined_tests.reviewed_at END,
           updated_at = now()`,
        [
          crypto.randomUUID(),
          job.project_id,
          job.environment_id ?? null,
          job.id,
          t.testKey,
          t.name,
          t.kind,
          t.format,
          t.deviceProfile,
          t.requiresAuth,
          t.stepsCount,
          t.originalSteps ?? null,
          t.shrinkTrials ?? null,
          t.content,
        ],
      );
    }
  }

  // Deduplicate catalog coverage entries (from explicit details.catalogCoverage and web engine coverage).
  const deduped = new Map<string, {
    id: string;
    catalogKind: string;
    itemKey: string;
    status: string;
    source: string;
    statusCode: number | null;
    durationMs: number | null;
    detail: Record<string, unknown>;
  }>();

  if (job.engine === 'web' && Array.isArray(clean.coverage)) {
    const failedWebLocations = new Set<string>();
    for (const a of parseAssertions(clean.assertions)) {
      if (a.status === 'failed' && a.probe.surface === 'web') failedWebLocations.add(a.probe.location);
    }
    for (const cov of clean.coverage.slice(0, 3000)) {
      if (cov?.surface !== 'web' || typeof cov?.location !== 'string' || !cov.location.trim()) continue;
      const itemKey = cov.location.slice(0, 320);
      deduped.set(`web-route\u001f${itemKey}`, {
        id: crypto.randomUUID(),
        catalogKind: 'web-route',
        itemKey,
        status: failedWebLocations.has(itemKey) ? 'error' : 'clean',
        source: 'web',
        statusCode: null,
        durationMs: null,
        detail: cov.deviceProfile ? {deviceProfile: String(cov.deviceProfile).slice(0, 80)} : {},
      });
    }
  }

  if (Array.isArray(details?.catalogCoverage)) {
    for (const raw of details.catalogCoverage.slice(0, 5000)) {
      const parsed = catalogCoverageItemSchema.safeParse(raw);
      if (!parsed.success) continue;
      const item = parsed.data;
      deduped.set(`${item.catalogKind}\u001f${item.itemKey}`, {
        id: crypto.randomUUID(),
        catalogKind: item.catalogKind,
        itemKey: item.itemKey,
        status: item.status,
        source: item.source,
        statusCode: item.statusCode ?? null,
        durationMs: item.durationMs ?? null,
        detail: item.detail ?? {},
      });
    }
  }

  if (deduped.size > 0) {
    await c.query(
      `INSERT INTO catalog_coverage(
         id, project_id, environment_id, catalog_kind, item_key, status, source,
         last_job_id, last_status_code, duration_ms, hit_count, detail, last_checked_at
       )
       SELECT
         (x->>'id')::uuid, $1, $2, x->>'catalogKind', x->>'itemKey', x->>'status', x->>'source',
         CASE WHEN x->>'status' IN ('uncovered', 'skipped') THEN NULL ELSE $3::uuid END,
         NULLIF(x->>'statusCode', '')::int,
         NULLIF(x->>'durationMs', '')::int,
         CASE WHEN x->>'status' IN ('uncovered', 'skipped') THEN 0 ELSE 1 END,
         COALESCE(x->'detail', '{}'::jsonb),
         CASE WHEN x->>'status' IN ('uncovered', 'skipped') THEN NULL ELSE now() END
       FROM jsonb_array_elements($4::jsonb) x
       ON CONFLICT (project_id, catalog_kind, item_key) DO UPDATE SET
         environment_id = COALESCE(excluded.environment_id, catalog_coverage.environment_id),
         status = CASE
           WHEN excluded.status IN ('uncovered', 'skipped') AND catalog_coverage.status NOT IN ('uncovered', 'skipped') THEN catalog_coverage.status
           ELSE excluded.status
         END,
         source = CASE
           WHEN excluded.status IN ('uncovered', 'skipped') AND catalog_coverage.status NOT IN ('uncovered', 'skipped') THEN catalog_coverage.source
           ELSE excluded.source
         END,
         last_job_id = COALESCE(excluded.last_job_id, catalog_coverage.last_job_id),
         last_status_code = COALESCE(excluded.last_status_code, catalog_coverage.last_status_code),
         duration_ms = COALESCE(excluded.duration_ms, catalog_coverage.duration_ms),
         detail = CASE WHEN excluded.detail <> '{}'::jsonb THEN excluded.detail ELSE catalog_coverage.detail END,
         last_checked_at = CASE
           WHEN excluded.status IN ('uncovered', 'skipped') THEN catalog_coverage.last_checked_at
           ELSE now()
         END,
         hit_count = CASE
           WHEN excluded.status IN ('uncovered', 'skipped') THEN catalog_coverage.hit_count
           ELSE catalog_coverage.hit_count + 1
         END,
         updated_at = now()`,
      [job.project_id, job.environment_id ?? null, job.id, JSON.stringify([...deduped.values()])],
    );
  }
}

async function seedLiveApiCatalogCoverage(
  c: pg.PoolClient,
  job: any,
  inventory: {schemaPath: string; schemaSha256: string; operations: {method: string; path: string}[]}[],
) {
  const ops = new Map<string, {id: string; key: string; schemaPath: string}>();
  for (const schema of inventory) {
    for (const op of schema.operations) {
      const key = `${op.method} ${op.path}`.slice(0, 320);
      if (!ops.has(key)) ops.set(key, {id: crypto.randomUUID(), key, schemaPath: schema.schemaPath});
    }
  }
  if (!ops.size) return;
  await c.query(
    `INSERT INTO catalog_coverage(id, project_id, environment_id, catalog_kind, item_key, status, source, detail)
     SELECT (x->>'id')::uuid, $1, $2, 'api-op', x->>'key', 'uncovered', 'live-schema', jsonb_build_object('schemaPath', x->>'schemaPath')
     FROM jsonb_array_elements($3::jsonb) x
     ON CONFLICT (project_id, catalog_kind, item_key) DO NOTHING`,
    [job.project_id, job.environment_id ?? null, JSON.stringify([...ops.values()])],
  );
}

async function maybeQueueAutoUxReview(c: pg.PoolClient, job: any, clean: any) {
  if (job.input?.autoUxReview !== true) return;
  const captured = Array.isArray(clean?.details?.capturedScreens) ? clean.details.capturedScreens : [];
  if (!captured.length) {
    await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'auto_ux_review_skipped',$2)", [job.id, {reason: 'no-captured-screens'}]);
    return;
  }
  const breaker = (await c.query("SELECT next_probe_at FROM circuit_breakers WHERE key='models' AND state='open' AND next_probe_at > now()")).rows[0];
  if (breaker) {
    await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'auto_ux_review_skipped',$2)", [job.id, {reason: 'model-breaker-open', nextProbeAt: breaker.next_probe_at}]);
    return;
  }
  const uxJobId = crypto.randomUUID();
  await c.query(
    "INSERT INTO jobs(id,project_id,engine,input,device_id,environment_id,data_class) VALUES($1,$2,'ux-review',$3,NULL,$4,$5)",
    // A follow-up built from this job's evidence inherits its data class (CONTRACTS.md §6).
    [uxJobId, job.project_id, {sourceJobIds: [job.id], sourceEngines: ['mobile-explore'], maxImages: 8, automatic: true}, job.environment_id, maxDataClass(job.data_class)],
  );
  await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'auto_ux_review_queued',$2)", [job.id, {uxJobId, capturedScreens: captured.length}]);
}

/**
 * W11: a device job that ran away from its environment's host site recorded `correlatedLogStatus: 'remote-host'`.
 * Queue one `log-correlate` job; routing (`needsEnvironmentHost`) sends it to the host site. Its input carries only ids,
 * times, paths and finding titles from this job's own result; the logs themselves are read on the host.
 */
async function queueLogCorrelation(c: pg.PoolClient, job: any, clean: any) {
  const d = clean.details;
  const window = correlationWindow(d.correlatedLogWindow?.startIso, d.correlatedLogWindow?.endIso);
  if (!window) return;
  const buildId = d.correlatedLogBuildRunId ?? job.input?.buildJobId;
  const runIds = [job.id];
  if (typeof buildId === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(buildId) && buildId.toLowerCase() !== job.id) runIds.push(buildId);
  const input = logCorrelationInputSchema.safeParse({
    sourceJobId: job.id, ...window, runIds, paths: correlationPaths(clean), findings: correlationFindings(clean),
  });
  if (!input.success) return;
  const id = crypto.randomUUID();
  await c.query(
    "INSERT INTO jobs(id,project_id,engine,input,environment_id,data_class,parent_job_id,max_attempts) VALUES($1,$2,'log-correlate',$3,$4,$5,$6,1)",
    [id, job.project_id, input.data, job.environment_id, maxDataClass(job.data_class), job.id],
  );
  await c.query("UPDATE jobs SET result=jsonb_set(result,'{details,correlatedLogJobId}',to_jsonb($2::text)) WHERE id=$1", [job.id, id]);
  await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'log_correlation_queued',$2)", [job.id, {logCorrelationJobId: id, host: d.correlatedLogHost}]);
}

/** Attach the durable artifact and its line pointers to the completed source attempt in the same transaction. */
async function recordLogCorrelation(c: pg.PoolClient, job: any, clean: any) {
  const parsed = logCorrelationInputSchema.safeParse(job.input);
  if (!parsed.success || job.parent_job_id !== parsed.data.sourceJobId) return;
  const {sourceJobId, sinceIso, untilIso, findings} = parsed.data;
  const source = await c.query(
    `SELECT id FROM jobs WHERE id=$1 AND project_id=$2 AND environment_id=$3
       AND result->'details'->>'correlatedLogJobId'=$4 FOR UPDATE`,
    [sourceJobId, job.project_id, job.environment_id, job.id],
  );
  if (!source.rowCount) return;

  const uploaded = Array.isArray(clean.evidence) && clean.evidence.find((item: any) =>
    item?.name === CORRELATED_LOG_NAME && item.status === 'available' && typeof item.id === 'string');
  // Keep one artifact row and one stored object. Ownership by the source job also preserves its retention policy.
  const artifact = uploaded ? (await c.query(
    `UPDATE artifacts SET job_id=$3 WHERE id=$1 AND job_id=$2 AND sha256=$4
       AND name='correlated-logs.txt' AND status='available' RETURNING id,name,mime,sha256,size`,
    [uploaded.id, job.id, sourceJobId, uploaded.sha256],
  )).rows[0] : undefined;
  const d = clean.details ?? {};
  const noLines = d.correlatedLogStatus === 'no-matching-lines' && d.correlatedLogLines === 0;
  const patch = {
    correlatedLogStatus: noLines || artifact ? d.correlatedLogStatus : 'unavailable',
    correlatedLogLines: artifact ? d.correlatedLogLines : 0,
    correlatedLogArtifactId: artifact?.id ?? null,
    correlatedLogWindow: {sinceIso, untilIso},
    findingSides: (artifact || noLines) && Array.isArray(d.findingSides) ? d.findingSides : classifyFindings(findings, [], false),
    correlatedLogFailures: d.correlatedLogFailures ?? [],
  };
  const evidence = artifact ? [{...artifact, size: Number(artifact.size), status: 'available'}] : [];
  await c.query(
    `UPDATE jobs SET result=jsonb_set(
       jsonb_set(result,'{details}',result->'details'||$2::jsonb),
       '{evidence}',COALESCE(result->'evidence','[]'::jsonb)||$3::jsonb),
       data_class=GREATEST(data_class,$4),updated_at=now() WHERE id=$1`,
    [sourceJobId, JSON.stringify(patch), JSON.stringify(evidence), maxDataClass(job.data_class)],
  );
  await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'log_correlation_recorded',$2)", [sourceJobId, {logCorrelationJobId: job.id, status: patch.correlatedLogStatus, lines: patch.correlatedLogLines}]);
  await annotateIncidentsWithServerSide(c, job, sourceJobId, patch.findingSides);
}

/**
 * Y4.1: copy each assertion finding's server-side label and redacted server line onto its incident
 * (`details.serverSide`), so the dashboard and the digest show it. Only findings that point at `assertions[i]`.
 */
async function annotateIncidentsWithServerSide(c: pg.PoolClient, job: any, sourceJobId: string, sides: unknown) {
  if (!Array.isArray(sides) || !sides.length) return;
  const source = (await c.query("SELECT result->'assertions' AS assertions FROM jobs WHERE id=$1", [sourceJobId])).rows[0];
  const assertions = Array.isArray(source?.assertions) ? source.assertions : [];
  for (const side of sides.slice(0, 5000)) {
    const index = /^assertions\[(\d+)\]$/.exec(String(side?.findingId ?? ''))?.[1];
    const a = index === undefined ? undefined : assertions[Number(index)];
    if (!a?.probe || a.status !== 'failed') continue;
    const fingerprint = fingerprintFor(probeKeyFor(job.project_id, job.environment_id, a.probe), a.probe, a.signature);
    const serverSide = {side: side.side, reason: String(side.reason ?? '').slice(0, 300), joinedBy: side.joinedBy ?? null,
      excerpt: typeof side.serverExcerpt === 'string' ? side.serverExcerpt.slice(0, 240) : null,
      status: typeof side.serverStatus === 'number' ? side.serverStatus : null, sourceJobId, logCorrelationJobId: job.id};
    await c.query(
      "UPDATE incidents SET details=details||jsonb_build_object('serverSide',$3::jsonb),updated_at=now() WHERE project_id=$1 AND fingerprint=$2",
      [job.project_id, fingerprint, JSON.stringify(serverSide)],
    );
  }
}

async function maybeQueueAutoRepair(c: pg.PoolClient, job: any) {
  const project = (await c.query('SELECT config FROM projects WHERE id=$1', [job.project_id])).rows[0]?.config;
  if (!(project?.autoRepair && project.repairPolicy !== 'report' && project.sourcePath && project.testCommand?.length)) return;
  const incident = (await c.query('SELECT id FROM incidents WHERE job_id=$1', [job.id])).rows[0];
  if (!incident) return;
  const count = Number((await c.query('SELECT count(*) FROM repair_attempts WHERE incident_id=$1', [incident.id])).rows[0].count);
  if (count < 2)
    await c.query("INSERT INTO jobs(id,project_id,engine,input,device_id,environment_id,data_class) VALUES($1,$2,'repair',$3,$4,$5,$6)", [crypto.randomUUID(), job.project_id, {incidentId: incident.id, automatic: true}, job.device_id, job.environment_id, maxDataClass(job.data_class)]);
}

async function recordRepair(c: pg.PoolClient, job: any, clean: any) {
  const incidentId = job.input.incidentId;
  if (clean.status !== 'passed' && incidentId)
    await c.query("UPDATE incidents SET status='blocked',details=details||jsonb_build_object('lastRepairAttempt',$2::jsonb),updated_at=now() WHERE id=$1 AND project_id=$3", [incidentId, JSON.stringify(clean), job.project_id]);
  await c.query('INSERT INTO repair_attempts(id,incident_id,job_id,result) VALUES($1,$2,$3,$4)', [crypto.randomUUID(), incidentId || null, job.id, clean]);
  if (clean.status === 'passed' && clean.details?.verified === true && incidentId) {
    const resolved = await c.query(
      "UPDATE incidents SET status=CASE WHEN ($2::jsonb->'details'->>'deploymentVerified')='true' THEN 'resolved' ELSE 'verified' END,kanban_stage=CASE WHEN ($2::jsonb->'details'->>'deploymentVerified')='true' THEN 'resolved' ELSE 'in_fix' END,resolution=$2,updated_at=now() WHERE id=$1 AND project_id=$3 RETURNING id",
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
  if (job.engine === 'log-correlate') {
    await recordLogCorrelation(c, job, candidate);
    return;
  }
  const assertions = job.engine === 'investigate' ? [] : parseAssertions(candidate.assertions);
  if (assertions.length && job.input?.appVersion === undefined) await resolveDeferredPasses(c, job, assertions);
  if (job.engine === 'repair' && candidate.details?.verified && job.input.incidentId) {
    const nextStatus = candidate.details.deploymentVerified ? 'resolved' : 'verified';
    const nextStage = candidate.details.deploymentVerified ? 'resolved' : 'in_fix';
    await c.query('UPDATE incidents SET status=$2,kanban_stage=$3,resolution=$4,updated_at=now() WHERE id=$1 AND project_id=$5', [job.input.incidentId, nextStatus, nextStage, candidate, job.project_id]);
    await c.query('UPDATE repair_attempts SET result=$2 WHERE job_id=$1', [job.id, candidate]);
    await c.query('INSERT INTO lessons(id,project_id,incident_id,content,verified) VALUES($1,$2,$3,$4,true)', [crypto.randomUUID(), job.project_id, job.input.incidentId, JSON.stringify(candidate.details.learning || {summary: candidate.summary})]);
  }
}
